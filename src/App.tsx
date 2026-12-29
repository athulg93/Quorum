/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Blocks,
  BookOpen,
  FolderKanban,
  GitBranch,
  MessageSquare,
  Plus,
  RotateCcw,
  ScrollText,
  Search,
  Settings,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { api, type HydratedState } from './api/client';
import { AdaptersView } from './components/AdaptersView';
import { InspectorDrawer, type InspectorTab } from './components/InspectorDrawer';
import { LogsView } from './components/LogsView';
import { PlayersView } from './components/PlayersView';
import {
  AgentEditorModal,
  AssignPlayersModal,
  NewRoomModal,
  playerToAgentInstance,
} from './components/RoomModals';
import { RoomStage } from './components/RoomStage';
import { StandardsView } from './components/StandardsView';
import { VendorConnectModal } from './components/VendorConnectModal';
import { WorkflowsView } from './components/WorkflowsView';
import { WorkspaceView } from './components/WorkspaceView';
import {
  COLLABORATION_MODES,
  type AgentInstance,
  type Artifact,
  type Message,
  type PlayerProfile,
  type ReasoningLevel,
  type Room,
  type UsageReport,
} from './shared/types';

type ActiveSection = 'players' | 'rooms' | 'workflows' | 'workspace' | 'adapters' | 'standards' | 'logs';

export default function App() {
  const [state, setState] = useState<HydratedState | null>(null);
  const [loading, setLoading] = useState(true);
  const [bannerError, setBannerError] = useState<string | null>(null);

  const [section, setSection] = useState<ActiveSection>('rooms');
  const [activeRoomId, setActiveRoomId] = useState<string | null>(null);
  const [roomSearch, setRoomSearch] = useState('');
  const [leftSidebarOpen, setLeftSidebarOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('participants');
  const [settingsMenuOpen, setSettingsMenuOpen] = useState(false);
  const [usageReport, setUsageReport] = useState<UsageReport | null>(null);
  const stateRefreshSeq = useRef(0);
  const usageRefreshSeq = useRef(0);
  const activeRoomIdRef = useRef<string | null>(null);

  const isFocusMode = section === 'rooms' && !leftSidebarOpen && !inspectorOpen;

  const handleToggleFocusMode = useCallback(() => {
    if (!leftSidebarOpen && !inspectorOpen) {
      setLeftSidebarOpen(true);
      setInspectorOpen(true);
    } else {
      setLeftSidebarOpen(false);
      setInspectorOpen(false);
    }
  }, [leftSidebarOpen, inspectorOpen]);

  const navigateSection = useCallback((next: ActiveSection) => {
    setSection(next);
    if (next !== 'rooms') {
      setLeftSidebarOpen(true);
    }
    setSettingsMenuOpen(false);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === '\\' && section === 'rooms') {
        e.preventDefault();
        handleToggleFocusMode();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [section, handleToggleFocusMode]);

  const [newRoomModal, setNewRoomModal] = useState<{
    open: boolean;
    preselectedPlayerIds?: string[];
  }>({ open: false });
  const [assignPlayersOpen, setAssignPlayersOpen] = useState(false);
  const [vendorModal, setVendorModal] = useState<{ open: boolean; adapterId: string | null }>({
    open: false,
    adapterId: null,
  });
  const [editingAgent, setEditingAgent] = useState<{
    open: boolean;
    agent: AgentInstance | null;
  }>({ open: false, agent: null });

  const refreshState = useCallback(async () => {
    const requestId = ++stateRefreshSeq.current;
    try {
      const next = await api.getState();
      if (requestId !== stateRefreshSeq.current) return false;
      setState(next);
      setBannerError(null);
      setActiveRoomId((prev) => {
        if (prev && next.rooms.some((r) => r.id === prev)) return prev;
        return next.rooms[0]?.id ?? null;
      });
      return true;
    } catch (err: unknown) {
      if (requestId === stateRefreshSeq.current) {
        setBannerError(err instanceof Error ? err.message : 'Unable to reach local Quorum server.');
      }
      return false;
    } finally {
      if (requestId === stateRefreshSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshState();
  }, [refreshState]);

  const activeRoom = useMemo<Room | null>(() => {
    if (!state) return null;
    return state.rooms.find((r) => r.id === activeRoomId) ?? state.rooms[0] ?? null;
  }, [state, activeRoomId]);
  activeRoomIdRef.current = activeRoom?.id ?? null;

  const refreshUsage = useCallback(async (roomId?: string, forceRefresh = false) => {
    const requestId = ++usageRefreshSeq.current;
    const targetRoomId = roomId ?? activeRoomIdRef.current;
    try {
      const report = await api.getUsageReport(roomId, forceRefresh);
      if (requestId !== usageRefreshSeq.current) return;
      if (targetRoomId && activeRoomIdRef.current !== targetRoomId) return;
      setUsageReport(report);
    } catch {
      // Non-fatal usage polling error
    }
  }, []);

  useEffect(() => {
    setUsageReport(null);
    if (activeRoom?.id) {
      void refreshUsage(activeRoom.id);
    } else {
      usageRefreshSeq.current += 1;
    }
  }, [activeRoom?.id, refreshUsage]);

  // Live SSE subscription for active chat orchestration updates (authenticated via single-use ticket)
  useEffect(() => {
    if (!activeRoom?.id) return;
    const roomId = activeRoom.id;
    let cancelled = false;
    let source: EventSource | null = null;
    let reconnectTimer: number | null = null;
    let retryAttempt = 0;
    let hasConnectedOnce = false;

    const scheduleReconnect = () => {
      if (cancelled || reconnectTimer !== null) return;
      const delayMs = Math.min(500 * 2 ** retryAttempt, 5000);
      retryAttempt += 1;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        void connectSse();
      }, delayMs);
    };

    const connectSse = async () => {
      if (cancelled) return;
      try {
        const { ticket } = await api.createSseTicket(roomId);
        if (cancelled) return;

        source?.close();
        const es = new EventSource(
          `/api/v1/rooms/${encodeURIComponent(roomId)}/events?ticket=${encodeURIComponent(ticket)}`
        );
        source = es;

        es.onopen = () => {
          retryAttempt = 0;
          if (hasConnectedOnce) {
            if (!cancelled) {
              void refreshState();
              void refreshUsage(roomId);
            }
          }
          hasConnectedOnce = true;
        };

        es.onerror = () => {
          // Single-use SSE tickets cannot be reused by browser auto-reconnect; close & mint a fresh ticket
          es.close();
          if (source === es) {
            source = null;
          }
          scheduleReconnect();
        };

        es.onmessage = (event) => {
          try {
            const data = JSON.parse(event.data) as {
              type: string;
              roomId?: string;
              message?: Message;
              messageId?: string;
              delta?: string;
              runState?: Room['runState'];
              error?: string;
            };

            if (data.type === 'run.started') {
              setState((prev) => {
                if (!prev) return prev;
                return {
                  ...prev,
                  rooms: prev.rooms.map((r) =>
                    r.id === roomId ? { ...r, runState: 'running', pendingRelay: null } : r
                  ),
                };
              });
            } else if (data.type === 'turn.started' && data.message) {
              const startedMsg = data.message;
              setState((prev) => {
                if (!prev) return prev;
                return {
                  ...prev,
                  rooms: prev.rooms.map((r) => {
                    if (r.id !== roomId) return r;
                    const exists = r.messages.some((m) => m.id === startedMsg.id);
                    return {
                      ...r,
                      messages: exists ? r.messages : [...r.messages, startedMsg],
                    };
                  }),
                };
              });
            } else if (data.type === 'turn.delta' && data.messageId && data.delta) {
              const { messageId, delta } = data;
              setState((prev) => {
                if (!prev) return prev;
                return {
                  ...prev,
                  rooms: prev.rooms.map((r) => {
                    if (r.id !== roomId) return r;
                    return {
                      ...r,
                      messages: r.messages.map((m) =>
                        m.id === messageId ? { ...m, content: m.content + delta } : m
                      ),
                    };
                  }),
                };
              });
            } else if (data.type === 'turn.completed' && data.message) {
              const finished = data.message;
              setState((prev) => {
                if (!prev) return prev;
                return {
                  ...prev,
                  rooms: prev.rooms.map((r) => {
                    if (r.id !== roomId) return r;
                    const exists = r.messages.some((m) => m.id === finished.id);
                    return {
                      ...r,
                      messages: exists
                        ? r.messages.map((m) => (m.id === finished.id ? finished : m))
                        : [...r.messages, finished],
                    };
                  }),
                };
              });
            } else if (
              data.type === 'relay.required' ||
              data.type === 'approval.requested' ||
              data.type === 'artifact.created' ||
              data.type === 'run.done'
            ) {
              void refreshState();
              if (data.type === 'run.done') {
                void refreshUsage(roomId);
              }
            } else if (data.type === 'run.error' && data.error) {
              setBannerError(data.error);
              void refreshState();
            }
          } catch {
            // Ignore malformed SSE chunks
          }
        };
      } catch {
        scheduleReconnect();
      }
    };

    void connectSse();

    return () => {
      cancelled = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      source?.close();
    };
  }, [activeRoom?.id, refreshState, refreshUsage]);

  const handleUpdateRoomById = async (
    roomId: string,
    patch: Parameters<typeof api.updateRoom>[1]
  ) => {
    try {
      const { room } = await api.updateRoom(roomId, patch);
      setState((prev) =>
        prev
          ? { ...prev, rooms: prev.rooms.map((r) => (r.id === room.id ? room : r)) }
          : prev
      );
    } catch (err: unknown) {
      setBannerError(err instanceof Error ? err.message : 'Failed to update chat.');
    }
  };

  const handleUpdateRoom = async (patch: Parameters<typeof api.updateRoom>[1]) => {
    if (!activeRoom) return;
    await handleUpdateRoomById(activeRoom.id, patch);
  };

  const handleSaveAgent = async (agent: AgentInstance) => {
    if (!activeRoom) return;
    const exists = activeRoom.agents.some((a) => a.id === agent.id);
    const nextAgents = exists
      ? activeRoom.agents.map((a) => (a.id === agent.id ? agent : a))
      : [...activeRoom.agents, agent];
    await handleUpdateRoom({ agents: nextAgents });
  };

  const handleRemoveAgent = async (agentId: string) => {
    if (!activeRoom) return;
    await handleUpdateRoom({
      agents: activeRoom.agents.filter((a) => a.id !== agentId),
    });
  };

  const handleQuickSwapAdapter = async (agentId: string, adapterId: string) => {
    if (!activeRoom || !state) return;
    const adapter = state.adapters.find((a) => a.id === adapterId);
    const nextAgents = activeRoom.agents.map((a) =>
      a.id === agentId
        ? {
            ...a,
            adapterId,
            model: adapter?.defaultModel ?? a.model,
            reasoningLevel: adapter?.defaultLevel ?? 'auto',
          }
        : a
    );
    await handleUpdateRoom({ agents: nextAgents });
  };

  const handleQuickSwapModel = async (agentId: string, model: string) => {
    if (!activeRoom) return;
    const nextAgents = activeRoom.agents.map((a) =>
      a.id === agentId ? { ...a, model } : a
    );
    await handleUpdateRoom({ agents: nextAgents });
  };

  const handleQuickSwapLevel = async (agentId: string, reasoningLevel: ReasoningLevel) => {
    if (!activeRoom) return;
    const nextAgents = activeRoom.agents.map((a) =>
      a.id === agentId ? { ...a, reasoningLevel } : a
    );
    await handleUpdateRoom({ agents: nextAgents });
  };

  const handleAssignPlayerToRoom = async (player: PlayerProfile, roomId: string) => {
    if (!state) return;
    const targetRoom = state.rooms.find((r) => r.id === roomId);
    if (!targetRoom) return;

    const baseSeat = playerToAgentInstance(player);
    const sameNameCount = targetRoom.agents.filter((a) => a.playerId === player.id).length;
    const seat: AgentInstance = {
      id: `ag_${Math.random().toString(36).slice(2, 9)}`,
      playerId: player.id,
      name: sameNameCount > 0 ? `${player.name} #${sameNameCount + 1}` : player.name,
      role: baseSeat.role || player.role,
      seniority: player.seniority,
      tags: player.tags ?? [],
      customInstructions: player.description,
      adapterId: player.adapterId,
      model: player.model,
      reasoningLevel: player.reasoningLevel ?? 'auto',
      permissions: { ...player.permissions },
      sessionId: `sess_${Math.random().toString(36).slice(2, 9)}`,
      individualContext: '',
      isSupervisor: Boolean(player.isSupervisor),
    };

    await handleUpdateRoomById(roomId, {
      agents: [...targetRoom.agents, seat],
    });
  };

  const filteredRooms = useMemo(() => {
    if (!state) return [];
    const q = roomSearch.trim().toLowerCase().replace(/^#+/, '');
    if (!q) return state.rooms;
    return state.rooms.filter(
      (r) =>
        r.title.toLowerCase().includes(q) ||
        r.agents.some(
          (a) =>
            a.name.toLowerCase().includes(q) ||
            a.role.toLowerCase().includes(q) ||
            (a.seniority ?? '').toLowerCase().includes(q) ||
            (a.tags ?? []).some((t) => t.toLowerCase().includes(q))
        )
    );
  }, [state, roomSearch]);

  if (loading) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-white text-slate-600 text-sm">
        Loading local Quorum workspace...
      </div>
    );
  }

  if (!state) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-white p-6">
        <div className="max-w-md text-center space-y-4">
          <h1 className="font-display text-lg font-semibold text-slate-900">
            Unable to load Quorum
          </h1>
          <p className="text-sm text-slate-600">
            {bannerError || 'The local Quorum server did not respond.'}
          </p>
          <button
            type="button"
            onClick={() => {
              setLoading(true);
              setBannerError(null);
              void refreshState();
            }}
            className="inline-flex items-center justify-center px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md cursor-pointer"
          >
            Retry connection
          </button>
        </div>
      </div>
    );
  }

  const totalPendingApprovals = state.approvals.filter((a) => a.status === 'pending').length;

  return (
    <div className="h-screen w-screen overflow-hidden flex bg-white text-slate-900">
      {/* Left Navigation Rail (264px, collapsible for Full Focus Chat) */}
      {(leftSidebarOpen || section !== 'rooms') && (
      <aside className="w-[264px] shrink-0 border-r border-slate-200 bg-slate-50 flex flex-col h-full overflow-hidden">
        {/* Brand Header */}
        <div className="h-14 px-4 border-b border-slate-200 flex items-center justify-between gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setSection('rooms')}
            className="font-display text-[17px] font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 cursor-pointer"
          >
            Quorum
          </button>
          <button
            type="button"
            onClick={() => setNewRoomModal({ open: true })}
            className="h-7 inline-flex items-center gap-1 px-2.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New Chat</span>
          </button>
        </div>

        {/* Primary 2-Step Workflow Navigation: 1. Players -> 2. Chats */}
        <div className="px-2.5 pt-3 pb-2.5 border-b border-slate-200 space-y-1 shrink-0">
          <div className="px-2 pb-0.5 text-[11px] font-medium text-slate-400">Workspace Flow</div>
          <button
            type="button"
            onClick={() => setSection('players')}
            className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
              section === 'players'
                ? 'bg-white text-blue-700 border border-slate-200'
                : 'text-slate-700 hover:text-slate-900 hover:bg-white/70 border border-transparent'
            }`}
          >
            <span className="flex items-center gap-2">
              <Users className="w-3.5 h-3.5 shrink-0" />
              <span>1. Players</span>
            </span>
            <span className="font-mono text-[11px] text-slate-400 tabular-nums">
              {state.players.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setSection('rooms')}
            className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
              section === 'rooms'
                ? 'bg-white text-blue-700 border border-slate-200'
                : 'text-slate-700 hover:text-slate-900 hover:bg-white/70 border border-transparent'
            }`}
          >
            <span className="flex items-center gap-2">
              <MessageSquare className="w-3.5 h-3.5 shrink-0" />
              <span>2. Chats</span>
            </span>
            <span className="flex items-center gap-1.5 font-mono text-[11px] tabular-nums">
              {totalPendingApprovals > 0 && (
                <span className="text-amber-700">{totalPendingApprovals} gate</span>
              )}
              <span className="text-slate-400">{state.rooms.length}</span>
            </span>
          </button>
        </div>

        {/* Chats Search + List */}
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
          <div className="px-3 pt-2.5 pb-2 space-y-2 shrink-0">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={roomSearch}
                onChange={(e) => setRoomSearch(e.target.value)}
                placeholder="Search chats, players, or #tags..."
                className="w-full pl-8 pr-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
              />
            </div>
          </div>

          <div className="flex-1 overflow-y-auto px-2 pb-3 space-y-0.5">
            {filteredRooms.map((room) => {
              const selected = section === 'rooms' && activeRoom?.id === room.id;
              const pendingCount = state.approvals.filter(
                (a) => a.roomId === room.id && a.status === 'pending'
              ).length;
              const modeShort =
                COLLABORATION_MODES.find((m) => m.id === room.mode)?.shortLabel ?? room.mode;
              const rosterNames = room.agents.map((a) => a.name.split(' ')[0]).join(', ');

              return (
                <div
                  key={room.id}
                  onClick={() => {
                    setActiveRoomId(room.id);
                    setSection('rooms');
                  }}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      setActiveRoomId(room.id);
                      setSection('rooms');
                    }
                  }}
                  className={`group px-2.5 py-2 rounded-lg border transition-colors cursor-pointer ${
                    selected
                      ? 'bg-white border-slate-300 text-slate-900'
                      : 'bg-transparent border-transparent text-slate-700 hover:bg-white/70'
                  }`}
                >
                  <div className="flex items-start justify-between gap-1.5">
                    <span className="font-display text-[13px] font-semibold leading-snug truncate">
                      {room.title}
                    </span>
                    {state.rooms.length > 1 && (
                      <button
                        type="button"
                        onClick={async (e) => {
                          e.stopPropagation();
                          try {
                            await api.deleteRoom(room.id);
                            await refreshState();
                          } catch (err: unknown) {
                            setBannerError(err instanceof Error ? err.message : 'Unable to delete chat.');
                          }
                        }}
                        className="opacity-0 group-hover:opacity-100 p-0.5 text-slate-400 hover:text-red-600 transition-opacity cursor-pointer"
                        title="Delete chat"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-500 truncate">
                    {rosterNames || 'No players assigned'}
                  </div>
                  <div className="mt-1 text-[11px] text-slate-400 flex items-center gap-1.5 tabular-nums flex-wrap">
                    <span>{modeShort}</span>
                    {pendingCount > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-amber-700 font-medium">
                          {pendingCount} gate{pendingCount === 1 ? '' : 's'}
                        </span>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Secondary Platform Layers */}
        <nav className="p-2.5 space-y-0.5 border-t border-slate-200 shrink-0">
          {(
            [
              { id: 'adapters', label: 'Vendors & Models', icon: Blocks },
              { id: 'workflows', label: 'Workflows', icon: GitBranch },
              { id: 'workspace', label: 'Workspace Sandbox', icon: FolderKanban },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            const connectedCount =
              item.id === 'adapters'
                ? state.adapters.filter(
                    (a) =>
                      a.runtimeType !== 'manual_relay' &&
                      (a.status === 'ready' || a.status === 'relay_ready')
                  ).length
                : null;
            const totalVendors =
              item.id === 'adapters'
                ? state.adapters.filter((a) => a.runtimeType !== 'manual_relay').length
                : null;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigateSection(item.id)}
                className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? 'bg-white text-blue-700 border border-slate-200'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-white/60 border border-transparent'
                }`}
              >
                <span className="flex items-center gap-2 min-w-0">
                  <Icon className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">{item.label}</span>
                </span>
                {connectedCount !== null && totalVendors !== null && (
                  <span className="font-mono text-[11px] text-slate-400 tabular-nums shrink-0">
                    {connectedCount}/{totalVendors}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Quiet Local-First Footer + Settings & Developer Menu */}
        <div className="relative px-3 py-2.5 border-t border-slate-200 flex items-center justify-between text-[11px] text-slate-400 shrink-0">
          <span className="truncate">Apache 2.0 · Local</span>
          <button
            type="button"
            onClick={() => setSettingsMenuOpen((prev) => !prev)}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-md transition-colors cursor-pointer whitespace-nowrap ${
              settingsMenuOpen || section === 'standards' || section === 'logs'
                ? 'bg-white text-slate-900 border border-slate-200'
                : 'text-slate-500 hover:text-slate-900 hover:bg-white/70 border border-transparent'
            }`}
            title="Developer tools & workspace settings"
          >
            <Settings className="w-3 h-3" />
            <span>Settings & Dev</span>
          </button>

          {settingsMenuOpen && (
            <div className="absolute right-3 bottom-full mb-1.5 w-56 bg-white border border-slate-200 rounded-lg shadow-lg py-1 z-40">
              <div className="px-3 py-1.5 text-[10px] font-medium text-slate-400 border-b border-slate-100">
                Developer & Workspace
              </div>
              <button
                type="button"
                onClick={() => navigateSection('logs')}
                className={`w-full text-left px-3 py-2 text-xs flex items-center gap-2 transition-colors cursor-pointer ${
                  section === 'logs'
                    ? 'bg-blue-50 text-blue-700 font-medium'
                    : 'text-slate-700 hover:bg-slate-50'
                }`}
              >
                <ScrollText className="w-3.5 h-3.5 shrink-0" />
                <span>Protocol &amp; Audit Logs</span>
              </button>
              <button
                type="button"
                onClick={() => navigateSection('standards')}
                className={`w-full text-left px-3 py-2 text-xs flex items-center gap-2 transition-colors cursor-pointer ${
                  section === 'standards'
                    ? 'bg-blue-50 text-blue-700 font-medium'
                    : 'text-slate-700 hover:bg-slate-50'
                }`}
              >
                <BookOpen className="w-3.5 h-3.5 shrink-0" />
                <span>Standards & SDK (Dev)</span>
              </button>
              <button
                type="button"
                onClick={async () => {
                  setSettingsMenuOpen(false);
                  try {
                    const fresh = await api.resetDemo();
                    setState(fresh);
                    setActiveRoomId(fresh.rooms[0]?.id ?? null);
                    setSection('rooms');
                  } catch (err: unknown) {
                    setBannerError(err instanceof Error ? err.message : 'Unable to reset starter data.');
                  }
                }}
                className="w-full text-left px-3 py-2 text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-2 transition-colors cursor-pointer border-t border-slate-100"
              >
                <RotateCcw className="w-3.5 h-3.5 shrink-0 text-slate-400" />
                <span>Reset Starter Data</span>
              </button>
            </div>
          )}
        </div>
      </aside>
      )}

      {/* Main Content Area */}
      <main className="flex-1 min-w-0 flex flex-col h-full overflow-hidden">
        {bannerError && (
          <div className="px-5 py-2 bg-red-50 border-b border-red-200 flex items-center justify-between gap-3 text-xs text-red-700 shrink-0">
            <span>{bannerError}</span>
            <button
              type="button"
              onClick={() => setBannerError(null)}
              className="p-0.5 text-red-500 hover:text-red-800 cursor-pointer"
              aria-label="Dismiss error"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        <div className="flex-1 min-h-0 flex overflow-hidden">
          {section === 'players' && (
            <PlayersView
              players={state.players}
              rooms={state.rooms}
              adapters={state.adapters}
              customRoles={state.customRoles}
              onCreatePlayer={async (payload) => {
                const { player } = await api.createPlayer(payload);
                await refreshState();
                return player;
              }}
              onUpdatePlayer={async (playerId, patch) => {
                await api.updatePlayer(playerId, patch);
                await refreshState();
              }}
              onDeletePlayer={async (playerId) => {
                await api.deletePlayer(playerId);
                await refreshState();
              }}
              onAddCustomRole={async (role) => {
                await api.addCustomRole(role);
                await refreshState();
              }}
              onAssignPlayerToRoom={async (player, roomId) => {
                await handleAssignPlayerToRoom(player, roomId);
              }}
              onStartChatWithPlayer={(player) => {
                setNewRoomModal({ open: true, preselectedPlayerIds: [player.id] });
              }}
              onOpenVendorConnect={(adapterId) =>
                setVendorModal({ open: true, adapterId })
              }
            />
          )}

          {section === 'rooms' && activeRoom && (
            <>
              <RoomStage
                room={activeRoom}
                adapters={state.adapters}
                workflows={state.workflows}
                artifacts={state.artifacts}
                approvals={state.approvals}
                workspaceFiles={state.workspaceFiles}
                onWorkspaceFilesUpdated={(files) =>
                  setState((prev) => (prev ? { ...prev, workspaceFiles: files } : prev))
                }
                leftSidebarOpen={leftSidebarOpen}
                inspectorOpen={inspectorOpen}
                isFocusMode={isFocusMode}
                onToggleLeftSidebar={() => setLeftSidebarOpen((p) => !p)}
                onToggleInspector={() => setInspectorOpen((p) => !p)}
                onToggleFocusMode={handleToggleFocusMode}
                onOpenInspectorTab={(tab) => {
                  setInspectorOpen(true);
                  setInspectorTab(tab);
                }}
                onOpenAssignPlayers={() => setAssignPlayersOpen(true)}
                onEditAgent={(agent) => setEditingAgent({ open: true, agent })}
                onQuickSwapAdapter={handleQuickSwapAdapter}
                onQuickSwapModel={handleQuickSwapModel}
                onQuickSwapLevel={handleQuickSwapLevel}
                onUpdateRoom={handleUpdateRoom}
                onSendMessage={async (payload) => {
                  try {
                    await api.sendHumanMessage(activeRoom.id, payload);
                    await refreshState();
                  } catch (err: unknown) {
                    setBannerError(
                      err instanceof Error ? err.message : 'Unable to dispatch message.'
                    );
                    throw err;
                  }
                }}
                onPromptAgent={async (payload) => {
                  try {
                    await api.promptAgent(activeRoom.id, payload);
                    await refreshState();
                  } catch (err: unknown) {
                    setBannerError(err instanceof Error ? err.message : 'Unable to prompt player.');
                  }
                }}
                onConductQueue={async (action) => {
                  try {
                    await api.conductQueue(activeRoom.id, action);
                    await refreshState();
                  } catch (err: unknown) {
                    setBannerError(err instanceof Error ? err.message : 'Queue action failed.');
                  }
                }}
                onSubmitRelay={async (content, continueQueue) => {
                  try {
                    await api.submitRelay(activeRoom.id, { content, continueQueue });
                    await refreshState();
                  } catch (err: unknown) {
                    setBannerError(
                      err instanceof Error ? err.message : 'Unable to submit relay response.'
                    );
                    throw err;
                  }
                }}
                onInterrupt={async () => {
                  try {
                    await api.interruptRoom(activeRoom.id);
                    await refreshState();
                  } catch (err: unknown) {
                    setBannerError(err instanceof Error ? err.message : 'Unable to interrupt chat.');
                  }
                }}
                onResolveApproval={async (approvalId, decision, note, resumeQueue) => {
                  try {
                    await api.resolveApproval(approvalId, {
                      decision,
                      decisionNote: note,
                      resumeQueue,
                    });
                    await refreshState();
                  } catch (err: unknown) {
                    setBannerError(err instanceof Error ? err.message : 'Unable to resolve approval.');
                  }
                }}
              />

              {inspectorOpen && (
                <InspectorDrawer
                  room={activeRoom}
                  activeTab={inspectorTab}
                  onTabChange={setInspectorTab}
                  artifacts={state.artifacts}
                  approvals={state.approvals}
                  adapters={state.adapters}
                  usageReport={usageReport}
                  onRefreshUsage={() => refreshUsage(activeRoom.id, true)}
                  onEditAgent={(agent) => setEditingAgent({ open: true, agent })}
                  onAddAgent={() => setEditingAgent({ open: true, agent: null })}
                  onOpenAssignPlayers={() => setAssignPlayersOpen(true)}
                  onRemoveAgent={(agentId) => void handleRemoveAgent(agentId)}
                  onQuickSwapAdapter={(agentId, adapterId) =>
                    void handleQuickSwapAdapter(agentId, adapterId)
                  }
                  onQuickSwapModel={(agentId, model) =>
                    void handleQuickSwapModel(agentId, model)
                  }
                  onQuickSwapLevel={(agentId, level) =>
                    void handleQuickSwapLevel(agentId, level)
                  }
                  onOpenVendorConnect={(adapterId) =>
                    setVendorModal({ open: true, adapterId: adapterId ?? 'adapter_openai_api' })
                  }
                  onProposeWorkspaceWrite={async (artifact: Artifact, targetPath: string) => {
                    try {
                      await api.proposeArtifactToWorkspace(artifact.id, targetPath);
                      await refreshState();
                    } catch (err: unknown) {
                      setBannerError(err instanceof Error ? err.message : 'Unable to propose workspace write.');
                    }
                  }}
                  onResolveApproval={async (approvalId, decision, note, resumeQueue) => {
                    try {
                      await api.resolveApproval(approvalId, {
                        decision,
                        decisionNote: note,
                        resumeQueue,
                      });
                      await refreshState();
                    } catch (err: unknown) {
                      setBannerError(err instanceof Error ? err.message : 'Unable to resolve approval.');
                    }
                  }}
                />
              )}
            </>
          )}

          {section === 'rooms' && !activeRoom && (
            <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-3">
              <h2 className="font-display text-lg font-semibold text-slate-900">
                No Chats Yet
              </h2>
              <p className="text-sm text-slate-500 max-w-md">
                Create Players in your roster, then start a Chat and assign the players you want to collaborate together.
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSection('players')}
                  className="px-4 py-2 text-sm font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded-lg cursor-pointer"
                >
                  1. Manage Players
                </button>
                <button
                  type="button"
                  onClick={() => setNewRoomModal({ open: true })}
                  className="px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer"
                >
                  2. Start First Chat
                </button>
              </div>
            </div>
          )}

          {section === 'workflows' && (
            <WorkflowsView
              workflows={state.workflows}
              rooms={state.rooms}
              activeRoomId={activeRoom?.id ?? null}
              customRoles={state.customRoles}
              onCreateWorkflow={async (payload) => {
                const { workflow } = await api.createWorkflow(payload);
                await refreshState();
                return workflow;
              }}
              onUpdateWorkflow={async (id, patch) => {
                await api.updateWorkflow(id, patch);
                await refreshState();
              }}
              onDeleteWorkflow={async (id) => {
                await api.deleteWorkflow(id);
                await refreshState();
              }}
              onAttachWorkflowToRoom={async (roomId, workflowId) => {
                await api.updateRoom(roomId, { mode: 'custom', customWorkflowId: workflowId });
                await refreshState();
              }}
            />
          )}

          {section === 'workspace' && (
            <WorkspaceView
              workspaceRoot={state.workspaceRoot}
              files={state.workspaceFiles}
              activeRoom={activeRoom}
              onFilesUpdated={(files) =>
                setState((prev) => (prev ? { ...prev, workspaceFiles: files } : prev))
              }
              onToggleAttachToRoom={async (filePath) => {
                if (!activeRoom) return;
                const attached = activeRoom.attachedWorkspaceFiles.includes(filePath);
                const next = attached
                  ? activeRoom.attachedWorkspaceFiles.filter((p) => p !== filePath)
                  : [...activeRoom.attachedWorkspaceFiles, filePath];
                await handleUpdateRoom({ attachedWorkspaceFiles: next });
              }}
            />
          )}

          {section === 'adapters' && (
            <AdaptersView
              adapters={state.adapters}
              onUpdateAdapter={async (adapterId, patch) => {
                await api.updateAdapter(adapterId, patch);
                await refreshState();
              }}
              onCheckHealth={async (adapterId) => {
                await api.checkAdapterHealth(adapterId);
                await refreshState();
              }}
              onRefreshModels={async (adapterId) => {
                await api.refreshAdapterModels(adapterId);
                await refreshState();
              }}
              onOpenConnectModal={(adapterId) =>
                setVendorModal({ open: true, adapterId })
              }
              onDisconnectAdapter={async (adapterId) => {
                await api.disconnectAdapter(adapterId);
                await refreshState();
              }}
            />
          )}

          {section === 'standards' && (
            <StandardsView
              rooms={state.rooms}
              activeRoomId={activeRoom?.id ?? null}
              auditEvents={state.auditEvents}
            />
          )}

          {section === 'logs' && (
            <LogsView
              rooms={state.rooms}
              activeRoomId={activeRoom?.id ?? null}
              auditEvents={state.auditEvents}
            />
          )}
        </div>
      </main>

      {/* Modals */}
      <NewRoomModal
        isOpen={newRoomModal.open}
        players={state.players}
        preselectedPlayerIds={newRoomModal.preselectedPlayerIds}
        adapters={state.adapters}
        workflows={state.workflows}
        workspaceFiles={state.workspaceFiles}
        onClose={() => setNewRoomModal({ open: false })}
        onGoToPlayers={() => navigateSection('players')}
        onCreate={async (payload) => {
          const { room } = await api.createRoom(payload);
          await refreshState();
          setActiveRoomId(room.id);
          setSection('rooms');
        }}
      />

      {activeRoom && (
        <AssignPlayersModal
          isOpen={assignPlayersOpen}
          roomTitle={activeRoom.title}
          seatedAgents={activeRoom.agents}
          players={state.players}
          adapters={state.adapters}
          onClose={() => setAssignPlayersOpen(false)}
          onAssignPlayer={async (player) => {
            await handleAssignPlayerToRoom(player, activeRoom.id);
          }}
          onCreateCustomSeat={() => setEditingAgent({ open: true, agent: null })}
          onGoToPlayers={() => navigateSection('players')}
        />
      )}

      {editingAgent.open && (
        <AgentEditorModal
          key={editingAgent.agent?.id ?? 'new'}
          isOpen={editingAgent.open}
          initialAgent={editingAgent.agent}
          adapters={state.adapters}
          customRoles={state.customRoles}
          onAddCustomRole={async (role) => {
            await api.addCustomRole(role);
            await refreshState();
          }}
          onClose={() => setEditingAgent({ open: false, agent: null })}
          onSave={handleSaveAgent}
        />
      )}

      <VendorConnectModal
        isOpen={vendorModal.open}
        initialAdapterId={vendorModal.adapterId}
        adapters={state.adapters}
        activeRoom={activeRoom}
        onClose={() => setVendorModal({ open: false, adapterId: null })}
        onConnect={async (adapterId, mode, accountLabel) => {
          const res = await api.connectAdapter(adapterId, { mode, accountLabel });
          await refreshState();
          return {
            binaryDetected: res.binaryCheck?.detected,
            resolvedPath: res.binaryCheck?.resolvedPath,
            authStatus: res.authStatus,
          };
        }}
        onLaunchLogin={async (adapterId) => {
          const res = await api.launchAdapterLogin(adapterId);
          return { command: res.command };
        }}
        onSaveSecret={async (key, value) => {
          await api.saveSecret(key, value);
          await refreshState();
        }}
        onDisconnect={async (adapterId) => {
          await api.disconnectAdapter(adapterId);
          await refreshState();
        }}
        onAssignToAgent={async (agentId, adapterId) => {
          await handleQuickSwapAdapter(agentId, adapterId);
        }}
      />
    </div>
  );
}
